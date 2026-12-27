// FORK 2026-12-05 — the two-line area tabs, their menus and the chat head (area-tabs.ts).
import { describe, expect, it } from "vitest";
import {
  areaDropBefore,
  areaHint,
  areaMenuHtml,
  areaTabHtml,
  chatHeadButtonsHtml,
  chatHeadParts,
  chatHeadPathHtml,
  composerPlaceholder,
  megaHeadPathHtml,
  moveToAreaMenuHtml,
  shownAreaName,
  slavePickMenuHtml,
  ticketHeadPathHtml,
} from "./area-tabs.js";
import type { AreaStatus } from "./areas.js";
import { publishLook, resetLookPartsForTest } from "./look-parts.js";
import { readLookSetting } from "./look-settings.js";

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const work = { id: "work", name: "Work", icon: "🏭" };
const main = { id: "main", name: "Main", icon: "🏠" };
const status = (over: Partial<AreaStatus> = {}): AreaStatus => ({
  chats: 3,
  review: [],
  thinking: [],
  ...over,
});
const el = (html: string): HTMLElement => {
  const host = document.createElement("div");
  host.innerHTML = html;
  return host.firstElementChild as HTMLElement;
};

describe("areaTabHtml", () => {
  it("draws the icon and name on line one and the chat count on line two for a quiet area", () => {
    const tab = el(
      areaTabHtml(
        {
          area: work,
          status: status(),
          active: false,
          runColor: null,
          iconHtml: "🏭",
          hint: "Work: 3 chats.",
        },
        esc,
      ),
    );
    expect(tab.className).toBe("tab area-tab");
    expect(tab.dataset.areaId).toBe("work");
    expect(tab.dataset.hint).toBe("Work: 3 chats.");
    expect(tab.querySelector(".area-l1 .tab-icon-glyph")?.textContent).toBe("🏭");
    expect(tab.querySelector(".area-l1 .tab-title")?.textContent).toBe("Work");
    expect(tab.querySelector(".area-l2")?.textContent).toBe("3 chats");
    expect(tab.querySelector(".area-pill--quiet")).not.toBeNull();
    expect(tab.hasAttribute("style")).toBe(false);
  });

  it("says 'empty' for an area with no chat", () => {
    const tab = el(
      areaTabHtml(
        {
          area: work,
          status: status({ chats: 0 }),
          active: false,
          runColor: null,
          iconHtml: "🏭",
          hint: "",
        },
        esc,
      ),
    );
    expect(tab.querySelector(".area-l2")?.textContent).toBe("empty");
  });

  it("puts what waits to be reviewed and what thinks side by side, and glows in the run's colour", () => {
    const tab = el(
      areaTabHtml(
        {
          area: work,
          status: status({ review: ["a", "b"], thinking: ["c"] }),
          active: true,
          runColor: "#D97757",
          iconHtml: "🏭",
          hint: "",
        },
        esc,
      ),
    );
    expect(tab.className).toBe("tab area-tab tab-active tab-thinking area-review");
    expect(tab.getAttribute("style")).toBe(
      "--glow-color:#D9775780;--glow-bg:#D9775718;--glow-bg2:#D9775730",
    );
    const review = tab.querySelector<HTMLElement>(".area-pill--review");
    expect(review?.dataset.areaReview).toBe("work");
    expect(review?.textContent).toBe("2 to review");
    const think = tab.querySelector<HTMLElement>(".area-pill--thinking");
    expect(think?.textContent).toBe("1 thinking");
    expect(think?.getAttribute("style")).toBe("--area-think:#D97757");
    // The words sit in their own span, so a narrow tab can drop them and keep dot + number.
    expect([...tab.querySelectorAll(".area-w")].map((w) => w.textContent)).toEqual([
      " to review",
      " thinking",
    ]);
    expect(tab.querySelectorAll(".area-dot")).toHaveLength(2);
  });

  it("escapes the area's name and id", () => {
    const html = areaTabHtml(
      {
        area: { id: 'x"y', name: "<b>Bad</b>", icon: "📁" },
        status: status(),
        active: false,
        runColor: null,
        iconHtml: "📁",
        hint: '"quoted"',
      },
      esc,
    );
    expect(html).not.toContain("<b>");
    expect(html).toContain('data-area-id="x&quot;y"');
    expect(html).toContain('data-hint="&quot;quoted&quot;"');
  });
});

describe("areaHint", () => {
  const titles: Record<string, string> = { a: "Offer draft", b: "Map import", c: "Plan" };
  it("names the chats to review and the chats thinking", () => {
    expect(
      areaHint(work, status({ chats: 5, review: ["a"], thinking: ["b", "c"] }), (id) => titles[id]),
    ).toBe("Work: 5 chats. To review: Offer draft. Thinking: Map import, Plan.");
    expect(areaHint(work, status({ chats: 1 }), (id) => titles[id])).toBe("Work: 1 chat.");
    expect(areaHint(work, status({ chats: 0 }), (id) => titles[id])).toBe(
      "Work: no chat open. A click opens a new one.",
    );
  });
});

describe("areaMenuHtml", () => {
  const actions = (html: string) => {
    const host = document.createElement("div");
    host.innerHTML = html;
    return [...host.querySelectorAll<HTMLElement>("[data-area-action]")].map(
      (b) => b.dataset.areaAction,
    );
  };
  it("offers Main only a new chat and a new area", () => {
    expect(actions(areaMenuHtml(main, { canLeft: false, canRight: true }, esc))).toEqual([
      "new-chat",
      "new-area",
    ]);
  });
  it("offers another area all six, minus a move it cannot make", () => {
    expect(actions(areaMenuHtml(work, { canLeft: true, canRight: true }, esc))).toEqual([
      "new-chat",
      "rename",
      "new-area",
      "left",
      "right",
      "delete",
    ]);
    expect(actions(areaMenuHtml(work, { canLeft: false, canRight: false }, esc))).toEqual([
      "new-chat",
      "rename",
      "new-area",
      "delete",
    ]);
  });
});

describe("the chat menu's lists", () => {
  it("marks the chat's own area in Move to area and makes it not pressable", () => {
    const host = document.createElement("div");
    host.innerHTML = moveToAreaMenuHtml([main, work], "work", esc);
    const items = [...host.querySelectorAll<HTMLButtonElement>("button")];
    expect(items.map((b) => b.textContent)).toEqual(["🏠 Main", "✓ 🏭 Work"]);
    expect(items[0].dataset.moveArea).toBe("main");
    expect(items[1].disabled).toBe(true);
  });

  it("lists the other chats of the area to pick a slave from, or says there is none", () => {
    const host = document.createElement("div");
    host.innerHTML = slavePickMenuHtml([{ id: "t2", title: "🧪 Tests" }], esc);
    expect(host.querySelector<HTMLElement>("[data-slave-tab]")?.dataset.slaveTab).toBe("t2");
    host.innerHTML = slavePickMenuHtml([], esc);
    expect(host.querySelector<HTMLButtonElement>("button")?.disabled).toBe(true);
  });
});

describe("the chat head", () => {
  it("names the area, a small ›, then the chat, carrying the tab's classes", () => {
    const host = document.createElement("div");
    host.innerHTML = chatHeadPathHtml(
      {
        area: work,
        areaIconHtml: "🏭",
        titleHtml: '<span class="tab-title">Offer</span>',
        titleClasses: ["tab-frozen", "tab-renaming"],
        hint: "🧾 Offer",
      },
      esc,
    );
    expect(host.textContent).toBe("🏭Work›Offer");
    const chat = host.querySelector<HTMLElement>(".chat-head-chat");
    expect(chat?.className).toBe("chat-head-chat tab-frozen tab-renaming");
    expect(chat?.dataset.headAct).toBe("title");
  });

  it("shows 📊 only with a chart, and ✕ only where the chat can close", () => {
    const acts = (html: string) => {
      const host = document.createElement("div");
      host.innerHTML = html;
      return [...host.querySelectorAll<HTMLElement>("[data-head-act]")].map(
        (b) => b.dataset.headAct,
      );
    };
    expect(acts(chatHeadButtonsHtml({ gantt: null, canClose: true }))).toEqual(["menu", "close"]);
    expect(acts(chatHeadButtonsHtml({ gantt: { open: false }, canClose: false }))).toEqual([
      "gantt",
      "menu",
    ]);
    expect(chatHeadButtonsHtml({ gantt: { open: true }, canClose: false })).toContain(
      'aria-pressed="true"',
    );
  });
});

describe("areaDropBefore (where a dragged area tab lands)", () => {
  const bar = ["main", "work", "family", "garden"];

  it("takes the chat tabs' rule: the leading half of a tab is before it, the trailing half before the next", () => {
    expect(areaDropBefore(bar, "garden", "work", true)).toBe("work");
    expect(areaDropBefore(bar, "garden", "work", false)).toBe("family");
    expect(areaDropBefore(bar, "work", "garden", false)).toBeNull();
    expect(areaDropBefore(bar, "work", null, true)).toBeNull();
  });

  it("never lands before Main: Main's leading half means right after it", () => {
    expect(areaDropBefore(bar, "garden", "main", true)).toBe("work");
    expect(areaDropBefore(bar, "garden", "main", false)).toBe("work");
    // The area right after Main, dragged onto Main: after Main is the next one in the rest.
    expect(areaDropBefore(bar, "work", "main", true)).toBe("family");
    expect(areaDropBefore(["main", "work"], "work", "main", true)).toBeNull();
  });
});

describe("mega view and ticket view (§5.8BI)", () => {
  it("gives a root one calm line: no title, close, facts, bar or plan; the home chat keeps its chart", () => {
    const root = chatHeadParts({ root: true, home: false, railOnScreen: true, hasGantt: true });
    expect(root).toEqual({
      view: "mega",
      gantt: false,
      close: false,
      rename: false,
      facts: false,
      bar: false,
      slaveSwitch: false,
      ganttSwitch: false,
      sleep: false,
      plan: false,
    });
    expect(
      chatHeadParts({ root: true, home: true, railOnScreen: false, hasGantt: true }).gantt,
    ).toBe(true);
    expect(
      chatHeadParts({ root: true, home: true, railOnScreen: false, hasGantt: false }).gantt,
    ).toBe(false);
  });

  it("moves close, rename, Slave and Gantt to the card while the rail is on screen, and back when it is not", () => {
    const onCard = chatHeadParts({ root: false, home: false, railOnScreen: true, hasGantt: true });
    expect(onCard).toMatchObject({
      view: "ticket",
      gantt: false,
      close: false,
      rename: false,
      slaveSwitch: false,
      ganttSwitch: false,
      sleep: false,
      facts: true,
      bar: true,
      plan: true,
    });
    const inHead = chatHeadParts({ root: false, home: false, railOnScreen: false, hasGantt: true });
    expect(inHead).toMatchObject({
      gantt: true,
      close: true,
      rename: true,
      slaveSwitch: true,
      ganttSwitch: true,
      sleep: true,
    });
    expect(
      chatHeadParts({ root: false, home: false, railOnScreen: false, hasGantt: false }).gantt,
    ).toBe(false);
  });

  it("draws the mega head as the area and a mega-chat label, with no chat title or separator", () => {
    const host = document.createElement("div");
    host.innerHTML = megaHeadPathHtml({ area: work, areaIconHtml: "🏭" }, esc);
    expect(host.querySelector(".chat-head-area-name")?.textContent).toBe("Work");
    expect(host.querySelector(".chat-head-mega")?.textContent).toBe("mega-chat");
    expect(host.querySelector(".chat-head-sep")).toBeNull();
    expect(host.querySelector('[data-head-act="title"]')).toBeNull();
  });

  it("draws the ticket head as a real back button to the area, then the ticket's title", () => {
    const host = document.createElement("div");
    host.innerHTML = ticketHeadPathHtml(
      {
        area: { ...work, name: "R&D <lab>" },
        areaIconHtml: "🏭",
        titleHtml: '<span class="tab-title">Offer</span>',
        titleClasses: ["tab-frozen"],
        hint: 'A "long" title',
      },
      esc,
    );
    const back = host.querySelector<HTMLButtonElement>("button.chat-head-back");
    expect(back?.dataset.headAct).toBe("back");
    expect(back?.textContent).toBe("‹ R&D <lab>");
    const title = host.querySelector<HTMLElement>('[data-head-act="title"]');
    expect(title?.classList.contains("chat-head-chat--ticket")).toBe(true);
    expect(title?.classList.contains("tab-frozen")).toBe(true);
    expect(title?.dataset.hint).toBe('A "long" title');
    expect(title?.textContent).toBe("Offer");
  });

  it("words the composer for the view, with the page's own agent name", () => {
    expect(composerPlaceholder("mega", "Ada", "Work")).toBe("Tell Ada what you need in Work…");
    expect(composerPlaceholder("mega", " ", "Work")).toBe("Tell the agent what you need in Work…");
    expect(composerPlaceholder("ticket", "Ada", "Work")).toBe("Talk to this worker directly…");
  });
});

describe("a permanent area (FORK 2026-12-17)", () => {
  const esc = (t: string) => t;

  it("offers only a new chat and a new area in its menu", () => {
    const host = document.createElement("div");
    host.innerHTML = areaMenuHtml(
      { id: "kept", name: "Kept", icon: "📌" },
      { canLeft: false, canRight: false, fixed: true },
      esc,
    );
    const actions = [...host.querySelectorAll<HTMLElement>("[data-area-action]")].map(
      (b) => b.dataset.areaAction,
    );
    expect(actions).toEqual(["new-chat", "new-area"]);
  });

  it("is never a drop target's far side: nothing lands before it", () => {
    const bar = ["main", "kept", "work", "family"];
    expect(areaDropBefore(bar, "family", "main", true, ["kept"])).toBe("work");
    expect(areaDropBefore(bar, "family", "kept", true, ["kept"])).toBe("work");
  });
});

// 2026-12-22 (from Zen's page, INVENTORY rows 35 and 36): the box's words and Main's name in the reader's language.
describe("the reader's language", () => {
  const spanish = () => {
    resetLookPartsForTest();
    publishLook({ ...readLookSetting(undefined)!.defaults, lang: "es" }, true);
  };

  it("English stays as it was, with or without the look", () => {
    resetLookPartsForTest();
    expect(composerPlaceholder("mega", "Ada", "Main")).toBe("Tell Ada what you need in Main…");
    expect(shownAreaName("Main")).toBe("Main");
    publishLook({ ...readLookSetting(undefined)!.defaults, lang: "en" }, true);
    expect(composerPlaceholder("mega", "", "Work")).toBe("Tell the agent what you need in Work…");
    resetLookPartsForTest();
  });

  it("Spanish: the box asks what he needs in the area, and Main reads Principal", () => {
    expect(composerPlaceholder("mega", "Mia", "Regalo Navidad", "es")).toBe(
      "Dile a Mia qué necesitas en Regalo Navidad…",
    );
    expect(composerPlaceholder("mega", " ", "Main", "es")).toBe(
      "Dile al agente qué necesitas en Principal…",
    );
    expect(composerPlaceholder("ticket", "Mia", "Work", "es")).toBe(
      "Habla directamente con este trabajador…",
    );
    expect(shownAreaName("Main", "es")).toBe("Principal");
    expect(shownAreaName("Work", "es")).toBe("Work");
  });

  it("follows the look's language when none is given: the tab, the head and the box", () => {
    spanish();
    try {
      expect(composerPlaceholder("mega", "Mia", "Main")).toBe(
        "Dile a Mia qué necesitas en Principal…",
      );
      const tab = el(
        areaTabHtml(
          { area: main, status: status(), active: true, runColor: null, iconHtml: "🏠", hint: "" },
          esc,
        ),
      );
      expect(tab.querySelector(".tab-title")?.textContent).toBe("Principal");
      expect(tab.dataset.areaId).toBe("main");
      const host = document.createElement("div");
      host.innerHTML = megaHeadPathHtml({ area: main, areaIconHtml: "🏠" }, esc);
      expect(host.querySelector(".chat-head-area-name")?.textContent).toBe("Principal");
    } finally {
      resetLookPartsForTest();
    }
  });
});
