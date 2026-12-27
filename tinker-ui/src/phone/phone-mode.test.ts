// FORK 2026-10-19 (the owner: phone app) — phone mode: the pure gesture rules, and the controller
// against a minimal copy of the app.ts skeleton under jsdom.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dragProgress,
  edgeOf,
  edgeTarget,
  glowColorFromStyle,
  initPhoneMode,
  keyboardUp,
  lockAxis,
  phoneModeWanted,
  phoneQueryFlag,
  phoneTabsChanged,
  PHONE_STICKY_KEY,
  settleDrawer,
  type PhoneModeController,
  type PhoneModeDeps,
  type PhoneTab,
} from "./phone-mode";

describe("pure rules", () => {
  it("reads ?phone=1 / ?phone=0 and nothing else", () => {
    expect(phoneQueryFlag("?phone=1")).toBe(true);
    expect(phoneQueryFlag("?a=b&phone=0")).toBe(false);
    expect(phoneQueryFlag("?phone=yes")).toBeNull();
    expect(phoneQueryFlag("")).toBeNull();
  });

  it("is wanted for any one of narrow, in-app or sticky", () => {
    expect(phoneModeWanted({ narrow: false, inApp: false, sticky: false })).toBe(false);
    expect(phoneModeWanted({ narrow: true, inApp: false, sticky: false })).toBe(true);
    expect(phoneModeWanted({ narrow: false, inApp: true, sticky: false })).toBe(true);
    expect(phoneModeWanted({ narrow: false, inApp: false, sticky: true })).toBe(true);
  });

  it("finds the 48px edge bands", () => {
    expect(edgeOf(0, 412)).toBe("left");
    expect(edgeOf(48, 412)).toBe("left");
    expect(edgeOf(49, 412)).toBeNull();
    expect(edgeOf(363, 412)).toBeNull();
    expect(edgeOf(364, 412)).toBe("right");
    expect(edgeOf(412, 412)).toBe("right");
  });

  it("picks the panel of the half of the screen an edge drag starts in, the upper tab's from the top", () => {
    expect(edgeTarget("left", 100, 800, true)).toBe("nav");
    expect(edgeTarget("left", 700, 800, true)).toBe("exec");
    expect(edgeTarget("right", 100, 800, true)).toBe("tickets");
    expect(edgeTarget("right", 700, 800, true)).toBe("panels");
    // no tickets drawer: the whole right edge is the panels'
    expect(edgeTarget("right", 100, 800, false)).toBe("panels");
    expect(edgeTarget("left", 100, 800, false)).toBe("nav");
    // the half line belongs to the bottom half
    expect(edgeTarget("left", 399, 800, true)).toBe("nav");
    expect(edgeTarget("left", 400, 800, true)).toBe("exec");
    expect(edgeTarget("right", 400, 800, true)).toBe("panels");
  });

  it("locks an axis only after 10px, and to the dominant one", () => {
    expect(lockAxis(6, 6)).toBeNull();
    expect(lockAxis(12, 3)).toBe("x");
    expect(lockAxis(-3, 12)).toBe("y");
    expect(lockAxis(-12, 3)).toBe("x");
  });

  it("follows the finger, clamped to 0..1, per side and start state", () => {
    expect(dragProgress("left", false, 160, 320)).toBe(0.5);
    expect(dragProgress("left", false, -50, 320)).toBe(0);
    expect(dragProgress("left", true, -80, 320)).toBe(0.75);
    expect(dragProgress("right", false, -160, 320)).toBe(0.5);
    expect(dragProgress("right", true, 400, 320)).toBe(0);
  });

  it("opens past 35% or on a flick faster than 0.4 px/ms", () => {
    expect(settleDrawer(0.34, 0, false)).toBe(false);
    expect(settleDrawer(0.36, 0, false)).toBe(true);
    expect(settleDrawer(0.1, 0.5, false)).toBe(true);
    expect(settleDrawer(0.9, -0.5, false)).toBe(false);
    // an open drawer closes once pushed back by 35%
    expect(settleDrawer(0.7, 0, true)).toBe(true);
    expect(settleDrawer(0.6, 0, true)).toBe(false);
    expect(settleDrawer(0.95, -0.5, true)).toBe(false);
  });

  it("takes the keyboard as up only with a field focused and the screen 150px shorter", () => {
    expect(keyboardUp(true, 500, 900)).toBe(true);
    expect(keyboardUp(true, 750, 900)).toBe(true);
    expect(keyboardUp(true, 760, 900)).toBe(false);
    // the page focuses the composer when it loads, with no keyboard
    expect(keyboardUp(true, 900, 900)).toBe(false);
    expect(keyboardUp(false, 500, 900)).toBe(false);
  });

  it("takes the solid colour out of the tab glow", () => {
    expect(glowColorFromStyle("#D9775780")).toBe("#D97757");
    expect(glowColorFromStyle(" #abcdef ")).toBe("#abcdef");
    expect(glowColorFromStyle("")).toBeNull();
  });
});

// ─── controller ──────────────────────────────────────────────────────────────

const SKELETON = `
<div id="app">
  <nav class="sidebar">
    <button class="nav-btn nav-active" data-tab="chat" data-hint="Chat"></button>
    <button class="nav-btn" data-tab="overview" data-hint="Overview"></button>
  </nav>
  <div class="topbar">
    <div class="tab-bar" id="tab-bar"><div class="tab-bar-scroll" id="tab-bar-scroll"></div></div>
    <div class="topbar-controls"><div class="toolbox"><span id="tb-voice-ctl" class="voice-ctl" hidden></span></div></div>
    <span id="after-controls"></span>
  </div>
  <div class="chat-area"></div>
  <div class="right-panels"><div id="tickets-rail"><button type="button" class="tk-add" data-tk-new="tinkerclaw">+</button></div><div class="rpanel" id="sessions-panel"><div id="sessions-list">
    <div class="session-row" data-session-key="k1"><span class="session-label">One</span><button class="session-delete-btn">x</button></div>
    <button type="button" class="proj-add" data-proj-new-chat="tinkerclaw">+ New chat</button>
  </div></div></div>
</div>`;

type Mq = { matches: boolean; listeners: Array<() => void> };

// The tinker-ui suite runs with isolate: false, so a stub left on window answers every later file in the worker
// (2026-12-25: look-morph read prefers-reduced-motion as true and its animated test failed). Put it back after each test.
const realMatchMedia = window.matchMedia;

function installMatchMedia(mq: Mq): void {
  window.matchMedia = vi.fn(() => ({
    get matches() {
      return mq.matches;
    },
    media: "(max-width: 820px)",
    addEventListener: (_: string, fn: () => void) => mq.listeners.push(fn),
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
}

function pointer(type: string, x: number, y: number, t: number, pointerType = "touch"): Event {
  const ev = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y });
  Object.defineProperty(ev, "pointerType", { value: pointerType });
  Object.defineProperty(ev, "pointerId", { value: 1 });
  Object.defineProperty(ev, "timeStamp", { value: t });
  return ev;
}

describe("initPhoneMode", () => {
  let mq: Mq;
  let tabs: PhoneTab[];
  let activeId: string;
  let running: Set<string>;
  let deps: PhoneModeDeps & { [k: string]: ReturnType<typeof vi.fn> | unknown };
  let ctl: PhoneModeController;

  beforeEach(() => {
    document.body.innerHTML = SKELETON;
    document.body.className = "";
    document.documentElement.className = "";
    sessionStorage.clear();
    localStorage.clear();
    mq = { matches: false, listeners: [] };
    installMatchMedia(mq);
    tabs = [
      { id: "tab-main", title: "🏠 Main" },
      { id: "tab-a", title: "Alpha <b>" },
      { id: "tab-b", title: "Bravo" },
    ];
    activeId = "tab-a";
    running = new Set(["tab-b"]);
    deps = {
      getTabs: () => tabs,
      getActiveTabId: () => activeId,
      isRunning: (id: string) => running.has(id),
      switchToTab: vi.fn((id: string) => {
        activeId = id;
      }),
      closeTab: vi.fn(),
      newMegaChat: vi.fn(),
      openSessions: vi.fn(),
    };
  });

  afterEach(() => {
    ctl?.destroy();
    window.matchMedia = realMatchMedia;
  });

  const header = () => document.getElementById("phone-header")!;
  const sheet = () => document.getElementById("phone-sheet")!;

  it("stays off on a wide desktop and changes nothing visible", () => {
    ctl = initPhoneMode(deps);
    expect(ctl.isActive()).toBe(false);
    expect(document.body.classList.contains("phone")).toBe(false);
    expect(header().hidden).toBe(true);
    expect(sheet().hidden).toBe(true);
    // the toolbox has not moved
    expect(document.querySelector(".topbar > .topbar-controls")).not.toBeNull();
    expect(ctl.back()).toBe(false);
  });

  // 2026-11-12: the handler that opens a reader link in a layer ran on a wide page too. The layer has no
  // close control there, so the chat was covered and the page was left with the browser's Back button.
  const clickViewerLink = (): MouseEvent => {
    const a = document.createElement("a");
    a.href = "/pdf/viewer/web/viewer.html?file=%2Fpdf%2Fpapers%2Fopen%2Fx%2Fa.pdf";
    a.target = "_blank";
    document.body.appendChild(a);
    const ev = new MouseEvent("click", { bubbles: true, cancelable: true });
    a.dispatchEvent(ev);
    return ev;
  };

  it("on a wide desktop a click on a reader link is left to open its new tab", () => {
    ctl = initPhoneMode(deps);
    const ev = clickViewerLink();
    expect(ev.defaultPrevented).toBe(false);
    expect(document.getElementById("pdf-reader-layer")).toBeNull();
  });

  it("in the phone layout a click on a reader link opens the reader layer", () => {
    mq.matches = true;
    ctl = initPhoneMode(deps);
    const ev = clickViewerLink();
    expect(ev.defaultPrevented).toBe(true);
    expect(document.getElementById("pdf-reader-layer")).not.toBeNull();
  });

  it("switches on and off live with the media query (fold / unfold)", () => {
    ctl = initPhoneMode(deps);
    mq.matches = true;
    mq.listeners.forEach((fn) => fn());
    expect(document.body.classList.contains("phone")).toBe(true);
    expect(header().hidden).toBe(false);
    expect(
      document.querySelector("nav.sidebar .phone-drawer-tools .topbar-controls"),
    ).not.toBeNull();
    mq.matches = false;
    mq.listeners.forEach((fn) => fn());
    expect(document.body.classList.contains("phone")).toBe(false);
    // the toolbox is back exactly where it was, before #after-controls
    const back = document.querySelector(".topbar > .topbar-controls");
    expect(back?.nextElementSibling?.id).toBe("after-controls");
  });

  it("takes the reading controls out of the drawer onto the page, and puts them back in the toolbox (2026-12-07)", () => {
    ctl = initPhoneMode(deps);
    mq.matches = true;
    mq.listeners.forEach((fn) => fn());
    const v = document.getElementById("tb-voice-ctl")!;
    // In the drawer they slid off screen with it and could not be touched while the voice read.
    expect(v.parentElement).toBe(document.body);
    expect(v.closest("nav.sidebar")).toBeNull();
    mq.matches = false;
    mq.listeners.forEach((fn) => fn());
    expect(v.parentElement?.classList.contains("toolbox")).toBe(true);
  });

  it("carries the corner lights to the drawer's foot, after the toolbox, and back to their place", () => {
    document
      .querySelector("nav.sidebar")!
      .insertAdjacentHTML("afterend", '<div class="status-lights" id="status-lights"></div>');
    ctl = initPhoneMode(deps);
    mq.matches = true;
    mq.listeners.forEach((fn) => fn());
    const slot = document.querySelector("nav.sidebar .phone-drawer-tools")!;
    expect(slot.lastElementChild?.id).toBe("status-lights");
    expect(slot.firstElementChild?.classList.contains("topbar-controls")).toBe(true);
    mq.matches = false;
    mq.listeners.forEach((fn) => fn());
    const lights = document.getElementById("status-lights")!;
    expect(lights.previousElementSibling?.matches("nav.sidebar")).toBe(true);
    expect(lights.parentElement?.id).toBe("app");
    // and again, a fold after an unfold
    mq.matches = true;
    mq.listeners.forEach((fn) => fn());
    expect(document.querySelector("nav.sidebar .phone-drawer-tools #status-lights")).not.toBeNull();
  });

  it("switches on inside the Android app (html.jarvis-app)", async () => {
    ctl = initPhoneMode(deps);
    document.documentElement.classList.add("jarvis-app");
    await new Promise((r) => setTimeout(r, 0));
    expect(ctl.isActive()).toBe(true);
  });

  it("?phone=1 is sticky for this browser tab", () => {
    sessionStorage.setItem(PHONE_STICKY_KEY, "1");
    ctl = initPhoneMode(deps);
    expect(ctl.isActive()).toBe(true);
  });

  describe("on", () => {
    beforeEach(() => {
      mq.matches = true;
      ctl = initPhoneMode(deps);
    });

    it("shows the active tab in the header, escaped", () => {
      expect(header().querySelector(".phone-chat-title")!.textContent).toBe("Alpha <b>");
      expect(header().querySelector(".phone-run-dot")!.classList.contains("on")).toBe(false);
      activeId = "tab-b";
      phoneTabsChanged();
      expect(header().querySelector(".phone-chat-title")!.textContent).toBe("Bravo");
      expect(header().querySelector(".phone-run-dot")!.classList.contains("on")).toBe(true);
    });

    it("lists every tab in order, marks the active one, Main has no ✕", () => {
      ctl.toggleSheet(true);
      expect(document.body.classList.contains("phone-sheet-open")).toBe(true);
      const rows = [...sheet().querySelectorAll<HTMLElement>("[data-phone-tab]")];
      expect(rows.map((r) => r.dataset.phoneTab)).toEqual(["tab-main", "tab-a", "tab-b"]);
      expect(rows[1].classList.contains("active")).toBe(true);
      expect(rows[0].querySelector("[data-phone-close]")).toBeNull();
      expect(rows[1].querySelector("[data-phone-close]")).not.toBeNull();
      expect(rows[2].querySelector(".phone-run-dot.on")).not.toBeNull();
      expect(sheet().innerHTML).toContain("Alpha &lt;b&gt;");
    });

    // FORK 2026-10-27 — an unread result: a still dot on its row, and on the header button while it
    // is another chat's (the dropdown is where to find it).
    it("marks unread chats in the list and on the header when the unread one is not on screen", () => {
      const unread = new Set(["tab-b"]);
      deps.isUnread = (id: string) => unread.has(id);
      phoneTabsChanged();
      ctl.toggleSheet(true);
      expect(sheet().querySelector('[data-phone-tab="tab-b"] .phone-unread-dot')).not.toBeNull();
      expect(sheet().querySelector('[data-phone-tab="tab-a"] .phone-unread-dot')).toBeNull();
      const elsewhere = header().querySelector<HTMLElement>(".phone-unread-elsewhere")!;
      expect(elsewhere.hidden).toBe(false);
      activeId = "tab-b"; // he opens it
      unread.clear();
      phoneTabsChanged();
      expect(elsewhere.hidden).toBe(true);
      expect(sheet().querySelector(".phone-unread-dot")).toBeNull();
    });

    // FORK 2026-12-06 (§5.8BI) — a butler ticket's unread answer is its root's to read: its row keeps the dot, the
    // header dot does not light for it; it lights for an unread root.
    it("keeps the header dot dark when only butler tickets are unread, and lights it for a root", () => {
      const unread = new Set(["tab-b"]);
      const tickets = new Set(["tab-b"]);
      deps.isUnread = (id: string) => unread.has(id);
      deps.waitsForOwner = (id: string) => unread.has(id) && !tickets.has(id);
      phoneTabsChanged();
      const elsewhere = header().querySelector<HTMLElement>(".phone-unread-elsewhere")!;
      expect(elsewhere.hidden).toBe(true);
      ctl.toggleSheet(true);
      expect(sheet().querySelector('[data-phone-tab="tab-b"] .phone-unread-dot')).not.toBeNull();
      unread.add("tab-main"); // the root chat's own answer
      phoneTabsChanged();
      expect(elsewhere.hidden).toBe(false);
    });

    it("re-renders when the tab array changes", () => {
      tabs.push({ id: "tab-c", title: "Charlie" });
      phoneTabsChanged();
      expect(sheet().querySelectorAll("[data-phone-tab]").length).toBe(4);
    });

    it("takes the running colour from the desktop tab glow", () => {
      document.getElementById("tab-bar-scroll")!.innerHTML =
        `<div class="tab" data-tab-id="tab-b" style="--glow-color:#16a34a80"></div>`;
      phoneTabsChanged();
      const dot = sheet().querySelector<HTMLElement>('[data-phone-tab="tab-b"] .phone-run-dot')!;
      expect(dot.getAttribute("style")).toContain("--run:#16a34a");
    });

    it("tap a row switches and closes the sheet", () => {
      ctl.toggleSheet(true);
      sheet().querySelector<HTMLElement>('[data-phone-tab="tab-b"] .phone-sheet-title')!.click();
      expect(deps.switchToTab).toHaveBeenCalledWith("tab-b");
      expect(document.body.classList.contains("phone-sheet-open")).toBe(false);
    });

    it("leaves an alt view for the chat when a chat is picked", () => {
      const chatNav = document.querySelector<HTMLElement>('.nav-btn[data-tab="chat"]')!;
      const clicked = vi.fn();
      chatNav.addEventListener("click", clicked);
      chatNav.classList.remove("nav-active");
      ctl.toggleSheet(true);
      sheet().querySelector<HTMLElement>('[data-phone-tab="tab-main"]')!.click();
      expect(clicked).toHaveBeenCalledTimes(1);
    });

    // Review fix: renderTabs rebuilds the sheet on every run-state change; a rebuild between the
    // finger going down and the click used to lose the tap.
    it("a tap survives a re-render between pointerdown and click", () => {
      ctl.toggleSheet(true);
      const close = sheet().querySelector<HTMLElement>('[data-phone-close="tab-a"]')!;
      close.dispatchEvent(pointer("pointerdown", 380, 120, 1000));
      running.add("tab-a");
      phoneTabsChanged(); // the row under the finger is gone; the click lands on the sheet
      const click = new MouseEvent("click", { bubbles: true });
      Object.defineProperty(click, "timeStamp", { value: 1080 });
      sheet().dispatchEvent(click);
      expect(deps.closeTab).toHaveBeenCalledWith("tab-a");
      expect(deps.switchToTab).not.toHaveBeenCalled();
    });

    it("a stale press is not replayed by a later stray click", () => {
      ctl.toggleSheet(true);
      sheet()
        .querySelector<HTMLElement>('[data-phone-tab="tab-b"]')!
        .dispatchEvent(pointer("pointerdown", 100, 120, 1000));
      const click = new MouseEvent("click", { bubbles: true });
      Object.defineProperty(click, "timeStamp", { value: 5000 });
      sheet().dispatchEvent(click);
      expect(deps.switchToTab).not.toHaveBeenCalled();
    });

    it("each row's ⋯ opens the desktop tab menu with the dropdown still open (2026-10-27), and the drawer has no New session (2026-10-19)", () => {
      ctl.destroy();
      const openTabMenu = vi.fn();
      const resetSession = vi.fn();
      ctl = initPhoneMode({ ...deps, openTabMenu, resetSession });
      ctl.toggleSheet(true);
      sheet().querySelector<HTMLElement>('[data-phone-menu="tab-main"]')!.click();
      expect(openTabMenu).toHaveBeenCalledWith("tab-main", expect.any(Number), expect.any(Number));
      expect(document.body.classList.contains("phone-sheet-open")).toBe(true);
      ctl.openDrawer("left");
      expect(document.querySelector('nav.sidebar [data-phone-act="reset"]')).toBeNull();
      expect(resetSession).not.toHaveBeenCalled();
    });

    it("without those deps there is no ⋯ and no reset row", () => {
      ctl.toggleSheet(true);
      expect(sheet().querySelector("[data-phone-menu]")).toBeNull();
      expect(document.querySelector('[data-phone-act="reset"]')).toBeNull();
    });

    it("✕ uses the desktop close path and does not switch", () => {
      ctl.toggleSheet(true);
      sheet().querySelector<HTMLElement>('[data-phone-close="tab-b"]')!.click();
      expect(deps.closeTab).toHaveBeenCalledWith("tab-b");
      expect(deps.switchToTab).not.toHaveBeenCalled();
    });

    // 2026-12-05 (mega-chat phase 2): with the area tabs on, the same chats under their area's heading.
    it("groups the chats under their areas in area order, with no heading for an area without a chat", () => {
      deps.areaGroups = () => [
        { id: "work", name: "Work", icon: "🏭", tabIds: ["tab-b"] },
        { id: "main", name: "Main", icon: "🏠", tabIds: ["tab-main", "tab-a"] },
      ];
      ctl.toggleSheet(true);
      const list = [...sheet().querySelectorAll<HTMLElement>(".phone-sheet-list > *")].slice(1);
      expect(
        list.map((el) =>
          el.classList.contains("phone-sheet-area") ? `# ${el.textContent}` : el.dataset.phoneTab,
        ),
      ).toEqual(["# 🏭Work1▾", "tab-b", "# 🏠Main2▾", "tab-main", "tab-a"]);
      // A heading is not a chat: a tap on it switches nothing.
      list[0].click();
      expect(deps.switchToTab).not.toHaveBeenCalled();
      // Off again: one flat list, as before.
      deps.areaGroups = () => null;
      ctl.render();
      expect(sheet().querySelectorAll(".phone-sheet-area")).toHaveLength(0);
      expect(sheet().querySelectorAll("[data-phone-tab]")).toHaveLength(3);
    });

    // 2026-12-24 (phone menu, fault 1): the desktop's area bar shows every area, so the phone lists every area too;
    // (fault 2) a tap on an area whose mega-chat is not open opens it, as the desktop area tab does.
    it("lists an area with no open chat, and a tap on an area heading opens that area's mega-chat", () => {
      deps.openArea = vi.fn();
      deps.reportMenu = vi.fn();
      deps.areaGroups = () => [
        { id: "main", name: "Main", icon: "🏠", tabIds: ["tab-main"], rootId: "tab-main" },
        { id: "family", name: "Family", icon: "👪", tabIds: [], rootId: null },
        { id: "work", name: "Work", icon: "🏭", tabIds: ["tab-b"], rootId: null },
      ];
      ctl.toggleSheet(true);
      const areas = [
        ...sheet().querySelectorAll<HTMLElement>(".phone-sheet-list [data-phone-area]"),
      ];
      expect(areas.map((el) => el.dataset.phoneArea)).toEqual(["main", "family", "work"]);
      sheet().querySelector<HTMLElement>('[data-phone-area="family"]')!.click();
      expect(deps.openArea).toHaveBeenCalledWith("family");
      expect(deps.switchToTab).not.toHaveBeenCalled();
      ctl.toggleSheet(true);
      sheet()
        .querySelector<HTMLElement>('[data-phone-area="work"] .phone-sheet-area-name')!
        .click();
      expect(deps.openArea).toHaveBeenLastCalledWith("work");
    });

    it("every row tap reports whether the chat on screen changed", () => {
      deps.reportMenu = vi.fn();
      ctl.toggleSheet(true);
      sheet().querySelector<HTMLElement>('[data-phone-tab="tab-b"]')!.click();
      expect(deps.reportMenu).toHaveBeenLastCalledWith(
        expect.stringContaining("stage=row switched=true"),
      );
      // A switch that changes nothing (the page refused it) is a failure line, never a silence.
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      deps.switchToTab = vi.fn();
      ctl.toggleSheet(true);
      sheet().querySelector<HTMLElement>('[data-phone-tab="tab-a"]')!.click();
      expect(deps.reportMenu).toHaveBeenLastCalledWith(
        expect.stringContaining("stage=row switched=false"),
      );
      expect(err).toHaveBeenCalled();
      err.mockRestore();
    });

    // 2026-12-06 (the owner): the mega-chat's row IS the area's header, so the area's name shows once.
    it("draws an area's mega-chat as the area's header row, with no second heading and no ✕", () => {
      deps.areaGroups = () => [
        { id: "work", name: "Work", icon: "🏭", tabIds: ["tab-a", "tab-b"], rootId: "tab-b" },
      ];
      ctl.toggleSheet(true);
      expect(sheet().querySelectorAll(".phone-sheet-area")).toHaveLength(0);
      const rows = [...sheet().querySelectorAll<HTMLElement>("[data-phone-tab]")];
      expect(rows.map((r) => r.dataset.phoneTab)).toEqual(["tab-b", "tab-a"]);
      expect(rows[0].classList.contains("phone-sheet-head")).toBe(true);
      expect(rows[0].dataset.phoneArea).toBe("work");
      expect(rows[0].querySelector("[data-phone-close]")).toBeNull();
      expect(rows[0].querySelector('[data-phone-fold="work"]')).not.toBeNull();
      expect(rows[1].classList.contains("phone-sheet-head")).toBe(false);
      expect(rows[1].querySelector('[data-phone-close="tab-a"]')).not.toBeNull();
    });

    it("a Zen chat as an area's header shows its name next to the Zen icon", () => {
      deps.isZenTab = (id: string) => id === "tab-main";
      deps.areaGroups = () => [
        { id: "main", name: "Main", icon: "🏠", tabIds: ["tab-main", "tab-a"], rootId: "tab-main" },
        { id: "work", name: "Work", icon: "🏭", tabIds: ["tab-b"], rootId: null },
      ];
      ctl.toggleSheet(true);
      const head = sheet().querySelector<HTMLElement>(
        '[data-phone-tab="tab-main"] .phone-sheet-title',
      )!;
      expect(head.querySelector(".zen-title-icon")).not.toBeNull();
      expect(head.textContent).toBe("🏠 Main");
    });

    // 2026-12-05/06: the chat menu folds an area's chats under its mega-chat.
    it("folds an area's tickets under its header and unfolds them, without opening a chat", () => {
      deps.areaGroups = () => [
        { id: "work", name: "Work", icon: "🏭", tabIds: ["tab-a", "tab-b"], rootId: "tab-b" },
        // As the app gives it (rootTabOf): Main's root is the home chat.
        { id: "main", name: "Main", icon: "🏠", tabIds: ["tab-main"], rootId: "tab-main" },
      ];
      ctl.toggleSheet(true);
      const ids = () =>
        [...sheet().querySelectorAll<HTMLElement>("[data-phone-tab]")].map(
          (r) => r.dataset.phoneTab,
        );
      expect(ids()).toEqual(["tab-b", "tab-a", "tab-main"]);
      const fold = () =>
        sheet().querySelector<HTMLElement>(
          '[data-phone-tab="tab-b"] button[data-phone-fold="work"]',
        );
      expect(fold()?.getAttribute("aria-expanded")).toBe("true");
      expect(fold()?.textContent).toBe("1▾");
      // An area with nothing to fold has no fold.
      expect(sheet().querySelectorAll("button[data-phone-fold]")).toHaveLength(1);
      fold()!.click();
      expect(ids()).toEqual(["tab-b", "tab-main"]);
      expect(fold()?.textContent).toBe("1▸");
      expect(sheet().querySelector('[data-phone-sum="work"]')?.textContent).toBe("1 chatall quiet");
      expect(deps.switchToTab).not.toHaveBeenCalled();
      expect(document.body.classList.contains("phone-sheet-open")).toBe(true);
      // Still folded after a re-render and after a reload of the page.
      phoneTabsChanged();
      expect(ids()).toEqual(["tab-b", "tab-main"]);
      ctl.destroy();
      ctl = initPhoneMode(deps);
      ctl.toggleSheet(true);
      expect(ids()).toEqual(["tab-b", "tab-main"]);
      // The header row itself still opens the mega-chat.
      sheet().querySelector<HTMLElement>('[data-phone-tab="tab-b"] .phone-sheet-title')!.click();
      expect(deps.switchToTab).toHaveBeenCalledWith("tab-b");
      // A tap on the summary line unfolds.
      ctl.toggleSheet(true);
      sheet().querySelector<HTMLElement>('[data-phone-sum="work"]')!.click();
      expect(ids()).toEqual(["tab-b", "tab-a", "tab-main"]);
    });

    it("folded, the summary counts chats, thinking, blocked, waiting and new from their own signals", () => {
      tabs.push({ id: "tab-c", title: "Charlie" }, { id: "tab-d", title: "Delta" });
      const unread = new Set(["tab-a", "tab-c"]);
      deps.isUnread = (id: string) => unread.has(id);
      // tab-b runs (beforeEach); the area holds two held steps (an Allow waits) and a question for him.
      deps.areaWaits = (areaId: string) =>
        areaId === "work" ? { blocked: 2, asks: 1, pending: 0 } : null;
      deps.areaGroups = () => [
        {
          id: "work",
          name: "Work",
          icon: "🏭",
          tabIds: ["tab-main", "tab-a", "tab-b", "tab-c", "tab-d"],
          rootId: "tab-main",
        },
      ];
      ctl.toggleSheet(true);
      sheet().querySelector<HTMLElement>("button[data-phone-fold]")!.click();
      const parts = [...sheet().querySelectorAll<HTMLElement>(".phone-sum-part")].map(
        (e) => e.textContent,
      );
      expect(parts).toEqual(["4 chats", "1 thinking", "2 blocked", "1 waiting", "2 new"]);
      unread.clear();
      running.clear();
      deps.areaWaits = () => ({ blocked: 0, asks: 0, pending: 0 });
      phoneTabsChanged();
      expect(
        [...sheet().querySelectorAll<HTMLElement>(".phone-sum-part")].map((e) => e.textContent),
      ).toEqual(["4 chats", "all quiet"]);
    });

    // FORK 2026-12-06 (pending decisions, tinker-ui.md §5.8BK): the store's open decision of a ticket waits for him.
    // Each decision counts, not each chat: two on one ticket are 2 waiting, so blocked + waiting is the panel's count.
    it("folded, the pending panel's open decisions count as waiting, one each", () => {
      tabs.push({ id: "tab-c", title: "Charlie" });
      running.clear();
      // The panel's list for the area: two store decisions on one ticket, a guard ask and a guard hold.
      const asked: string[] = [];
      deps.areaWaits = (areaId: string) => {
        asked.push(areaId);
        return { blocked: 1, asks: 1, pending: 2 };
      };
      deps.areaGroups = () => [
        {
          id: "work",
          name: "Work",
          icon: "🏭",
          tabIds: ["tab-main", "tab-a", "tab-b", "tab-c"],
          rootId: "tab-main",
        },
      ];
      ctl.toggleSheet(true);
      sheet().querySelector<HTMLElement>("button[data-phone-fold]")!.click();
      expect(
        [...sheet().querySelectorAll<HTMLElement>(".phone-sum-part")].map((e) => e.textContent),
      ).toEqual(["3 chats", "1 blocked", "3 waiting"]);
      expect(asked).toContain("work");
    });

    it("an area whose mega-chat is not open, or that lost its root link, folds from its heading", () => {
      tabs.push({ id: "tab-c", title: "Charlie" });
      deps.areaGroups = () => [
        { id: "work", name: "Work", icon: "🏭", tabIds: ["tab-a", "tab-b"], rootId: "tab-x" },
        { id: "lost", name: "Lost", icon: "🔬", tabIds: ["tab-c"], rootId: null },
      ];
      ctl.toggleSheet(true);
      for (const id of ["work", "lost"]) {
        const fold = sheet().querySelector<HTMLElement>(
          `.phone-sheet-area button[data-phone-fold="${id}"]`,
        )!;
        expect(fold.querySelector(".phone-fold-chev")?.textContent).toBe("▾");
        fold.click();
      }
      expect(sheet().querySelectorAll("[data-phone-tab]")).toHaveLength(0);
      expect(sheet().querySelector('[data-phone-sum="work"] .phone-sum-chats')?.textContent).toBe(
        "2 chats",
      );
      expect(sheet().querySelector('[data-phone-sum="lost"] .phone-sum-chats')?.textContent).toBe(
        "1 chat",
      );
    });

    // FORK 2026-12-12 (mega-chat reminder): the Auto-remind switch shows exactly with Tasks, from the page's state.
    it("shows the Auto-remind switch with Tasks only, checked from the state, and reports a turn", () => {
      const remind = () => header().querySelector<HTMLElement>(".phone-remind")!;
      const input = () => header().querySelector<HTMLInputElement>("#phone-remind")!;
      const tasks = () => header().querySelector<HTMLElement>("#phone-tasks")!;
      let state: { on: boolean; file: string | null } | null = null;
      deps.toggleChart = vi.fn();
      deps.toggleTasks = vi.fn();
      deps.reminder = () => state;
      deps.setReminder = vi.fn();
      ctl.render();
      // tab-a is no area's root: no Tasks, no switch
      expect(tasks().hidden).toBe(true);
      expect(remind().hidden).toBe(true);
      deps.areaGroups = () => [
        { id: "work", name: "Work", icon: "🏭", tabIds: ["tab-a"], rootId: "tab-a" },
      ];
      ctl.render();
      expect(tasks().hidden).toBe(false);
      expect(remind().hidden).toBe(false);
      expect(tasks().nextElementSibling).toBe(remind());
      expect(input().disabled).toBe(true); // unread
      state = { on: true, file: "/tmp/r.md" };
      ctl.render();
      expect(input().disabled).toBe(false);
      expect(input().checked).toBe(true);
      expect(remind().dataset.hint).toContain("/tmp/r.md");
      input().click();
      expect(deps.setReminder).toHaveBeenCalledWith(false);
      // without the Tasks panel there is no switch either
      deps.toggleTasks = undefined;
      ctl.render();
      expect(remind().hidden).toBe(true);
    });

    it("the chat list plus and header alias both request a mega-chat", () => {
      ctl.toggleSheet(true);
      sheet().querySelector<HTMLElement>('[data-phone-act="new"]')!.click();
      document.getElementById("phone-new-btn")!.click();
      expect(deps.newMegaChat).toHaveBeenCalledTimes(2);
    });

    it("the tab list starts with the button row, 📄 included, and has no All chats… (2026-10-21)", () => {
      ctl.toggleSheet(true);
      expect(sheet().querySelector('[data-phone-act="all"]')).toBeNull();
      const rows = sheet().querySelectorAll(".phone-sheet-list > .phone-sheet-row");
      expect(rows[0]!.classList.contains("phone-sheet-tools")).toBe(true);
      expect(rows[0]!.querySelector('[data-phone-act="new"]')).not.toBeNull();
      expect(rows[0]!.querySelector('[data-phone-act="pdf"]')).not.toBeNull();
      expect(rows[rows.length - 1]!.classList.contains("phone-sheet-tools")).toBe(false);
    });

    it("in a plain browser the list's ⚙ opens the column's ⚙ card; the app keeps its own ⚙", async () => {
      const gear = vi.fn();
      document
        .querySelector("nav.sidebar")!
        .insertAdjacentHTML("beforeend", '<button id="nav-settings"></button>');
      document.getElementById("nav-settings")!.addEventListener("click", gear);
      ctl.toggleSheet(true);
      expect(sheet().querySelector('[data-phone-act="settings"]')).toBeNull();
      sheet().querySelector<HTMLElement>('[data-phone-act="pagesettings"]')!.click();
      expect(gear).not.toHaveBeenCalled(); // next tick, after this tap stops bubbling
      await new Promise((r) => setTimeout(r, 0));
      expect(gear).toHaveBeenCalledTimes(1);
    });

    it("📬 opens Zen Mail at /zen/ in the reader layer, and Back closes it (2026-10-21)", () => {
      ctl.toggleSheet(true);
      sheet().querySelector<HTMLElement>('[data-phone-act="zen"]')!.click();
      const layer = document.getElementById("pdf-reader-layer")!;
      expect(layer.querySelector("iframe")!.getAttribute("src")).toBe("/zen/");
      // 2026-10-25: no "Zen Mail" text and no ✕ over it; the name only titles the frame.
      expect(layer.querySelector("iframe")!.getAttribute("title")).toBe("Zen Mail");
      expect(layer.textContent).toBe("");
      expect(layer.querySelector("button")).toBeNull();
      expect(ctl.back()).toBe(true);
      expect(document.getElementById("pdf-reader-layer")).toBeNull();
    });

    it("☰ and ⋯ open one drawer at a time; the backdrop closes it", () => {
      document.getElementById("phone-menu-btn")!.click();
      expect(document.body.classList.contains("phone-left-open")).toBe(true);
      document.getElementById("phone-more-btn")!.click();
      expect(document.body.classList.contains("phone-left-open")).toBe(false);
      expect(document.body.classList.contains("phone-right-open")).toBe(true);
      document.querySelector<HTMLElement>(".phone-backdrop")!.click();
      expect(document.body.classList.contains("phone-right-open")).toBe(false);
    });

    it("🎯 in the header presses the exec panel's rim handle and lights up while exec mode is on", () => {
      // What app.ts mounts on desktop (panels/panel-handle.ts): a button that flips exec mode.
      const app = document.getElementById("app")!;
      const handle = document.createElement("button");
      handle.id = "rim-exec";
      handle.addEventListener("click", () => app.classList.toggle("exec-mode"));
      app.appendChild(handle);
      const exec = document.getElementById("phone-exec-btn")!;
      exec.click();
      expect(app.classList.contains("exec-mode")).toBe(true);
      expect(exec.classList.contains("tb-active")).toBe(true);
      exec.click();
      expect(app.classList.contains("exec-mode")).toBe(false);
      expect(exec.classList.contains("tb-active")).toBe(false);
    });

    // 2026-12-05 (mega-chat v2 on the phone): ☰, ⋯ and 🎯 became tabs on the panels' rims.
    describe("rim tabs", () => {
      const tab = (id: string) => document.getElementById(id) as HTMLButtonElement;
      const isOn = (cls: string) => document.body.classList.contains(cls);
      const flush = () => new Promise((r) => setTimeout(r, 0));
      /** What app.ts mounts on desktop (panels/panel-handle.ts): a button that flips exec mode. */
      const stubRimExec = () => {
        const app = document.getElementById("app")!;
        const handle = document.createElement("button");
        handle.id = "rim-exec";
        const pressed = vi.fn(() => app.classList.toggle("exec-mode"));
        handle.addEventListener("click", pressed);
        app.appendChild(handle);
        return { app, pressed };
      };

      it("are three wooden handles on the screen's edges, the header buttons kept as hidden aliases", () => {
        for (const [id, rim] of [
          ["phone-tab-nav", "right"],
          ["phone-tab-panels", "left"],
          ["phone-tab-exec", "right"],
        ] as const) {
          const el = tab(id);
          expect(el.parentElement, id).toBe(document.body);
          expect(el.hidden, id).toBe(false);
          // the desktop handle's look (base.css .rim-handle, look.css) and chevron
          expect(el.classList.contains("rim-handle"), id).toBe(true);
          expect(el.classList.contains(`rim-handle--${rim}`), id).toBe(true);
          expect(el.classList.contains("phone-rim-tab"), id).toBe(true);
          expect(el.querySelector("svg.rim-chevron"), id).not.toBeNull();
          expect(el.getAttribute("aria-expanded"), id).toBe("false");
          // no hover on a phone: a tap must not leave a tooltip behind
          expect(el.hasAttribute("data-hint"), id).toBe(false);
        }
        for (const id of ["phone-menu-btn", "phone-more-btn", "phone-exec-btn"]) {
          expect(header().querySelector(`#${id}`), id).not.toBeNull();
        }
        mq.matches = false;
        mq.listeners.forEach((fn) => fn());
        expect(tab("phone-tab-nav").hidden).toBe(true);
        expect(tab("phone-tab-panels").hidden).toBe(true);
        expect(tab("phone-tab-exec").hidden).toBe(true);
      });

      it("the nav and panels tabs open and close their drawer, one at a time, and turn their chevron", () => {
        tab("phone-tab-nav").click();
        expect(isOn("phone-left-open")).toBe(true);
        expect(tab("phone-tab-nav").getAttribute("aria-expanded")).toBe("true");
        expect(tab("phone-tab-nav").classList.contains("rim-handle--closed")).toBe(false);
        tab("phone-tab-panels").click();
        expect(isOn("phone-left-open")).toBe(false);
        expect(isOn("phone-right-open")).toBe(true);
        expect(tab("phone-tab-nav").getAttribute("aria-expanded")).toBe("false");
        expect(tab("phone-tab-panels").getAttribute("aria-expanded")).toBe("true");
        tab("phone-tab-panels").click();
        expect(isOn("phone-right-open")).toBe(false);
        expect(tab("phone-tab-panels").classList.contains("rim-handle--closed")).toBe(true);
      });

      it("a drawer a swipe opened or the backdrop closed shows on its tab too", () => {
        document.dispatchEvent(pointer("pointerdown", 5, 300, 0));
        document.dispatchEvent(pointer("pointermove", 30, 302, 50));
        document.dispatchEvent(pointer("pointermove", 200, 304, 400));
        document.dispatchEvent(pointer("pointerup", 200, 304, 600));
        expect(tab("phone-tab-nav").getAttribute("aria-expanded")).toBe("true");
        document.querySelector<HTMLElement>(".phone-backdrop")!.click();
        expect(tab("phone-tab-nav").getAttribute("aria-expanded")).toBe("false");
      });

      it("the tab rides the drawer's rim under the finger, and its release is not a second press", () => {
        const nav = tab("phone-tab-nav");
        document.dispatchEvent(pointer("pointerdown", 5, 300, 0));
        document.dispatchEvent(pointer("pointermove", 30, 302, 50));
        document.dispatchEvent(pointer("pointermove", 200, 304, 400));
        const m = /^translateX\(([\d.]+)px\)$/.exec(nav.style.transform);
        expect(m).not.toBeNull();
        expect(Number(m![1])).toBeGreaterThan(0);
        document.dispatchEvent(pointer("pointerup", 200, 304, 600));
        expect(nav.style.transform).toBe("");
        expect(isOn("phone-left-open")).toBe(true);
        // the click a browser may send at the end of a swipe that started on the tab
        nav.click();
        expect(isOn("phone-left-open")).toBe(true);
      });

      // 2026-12-11: an exec swipe moved only the tab and the Graphs panel came in after the finger lifted, so on the
      // phone the drawer looked empty while it was pulled, unlike the other drawers.
      it("an exec swipe slides the Graphs panel in under the finger, its tab on the rim, like the other drawers", () => {
        const { app } = stubRimExec();
        const panel = document.createElement("aside");
        panel.id = "exec-panel";
        app.appendChild(panel);
        deps.execPanel = vi.fn(() => panel);
        const y = Math.round(window.innerHeight * 0.75);
        const w = window.innerWidth;
        const x1 = Math.round(w * 0.5);
        document.dispatchEvent(pointer("pointerdown", 5, y, 0));
        document.dispatchEvent(pointer("pointermove", 30, y + 2, 50));
        document.dispatchEvent(pointer("pointermove", x1, y + 4, 400));
        // the panel's right edge is under the finger (x1 - 5 px in), the tab on that edge
        const m = /^translateX\((-?[\d.]+)px\)$/.exec(panel.style.transform);
        expect(m).not.toBeNull();
        expect(w + Number(m![1])).toBeCloseTo(x1 - 5, 0);
        expect(panel.style.visibility).toBe("visible");
        expect(tab("phone-tab-exec").style.transform).toBe(`translateX(${x1 - 5}px)`);
        document.dispatchEvent(pointer("pointerup", x1, y + 4, 600));
        expect(app.classList.contains("exec-mode")).toBe(true);
        expect(panel.style.transform).toBe("");
        expect(panel.style.visibility).toBe("");
        // a short, slow pull lets go: closed again, nothing left on the panel
        document.getElementById("rim-exec")!.click();
        expect(app.classList.contains("exec-mode")).toBe(false);
        document.dispatchEvent(pointer("pointerdown", 5, y, 5000));
        document.dispatchEvent(pointer("pointermove", 30, y + 2, 5050));
        document.dispatchEvent(pointer("pointermove", 60, y + 2, 5600));
        expect(panel.style.transform).not.toBe("");
        document.dispatchEvent(pointer("pointerup", 60, y + 2, 5900));
        expect(app.classList.contains("exec-mode")).toBe(false);
        expect(panel.style.transform).toBe("");
        expect(panel.style.visibility).toBe("");
      });

      it("the exec tab presses #rim-exec, lights the 🎯 alias, and Back closes exec after the drawers", () => {
        const { app, pressed } = stubRimExec();
        const back = (window as Window & { __jarvisBack?: () => boolean }).__jarvisBack!;
        tab("phone-tab-exec").click();
        expect(pressed).toHaveBeenCalledTimes(1);
        expect(app.classList.contains("exec-mode")).toBe(true);
        expect(isOn("phone-exec-open")).toBe(true);
        expect(tab("phone-tab-exec").getAttribute("aria-expanded")).toBe("true");
        expect(document.getElementById("phone-exec-btn")!.classList.contains("tb-active")).toBe(
          true,
        );
        ctl.openDrawer("right");
        expect(back()).toBe(true);
        expect(isOn("phone-right-open")).toBe(false);
        expect(app.classList.contains("exec-mode")).toBe(true);
        expect(back()).toBe(true);
        expect(app.classList.contains("exec-mode")).toBe(false);
        expect(isOn("phone-exec-open")).toBe(false);
        expect(tab("phone-tab-exec").getAttribute("aria-expanded")).toBe("false");
        expect(back()).toBe(false);
        expect(pressed).toHaveBeenCalledTimes(2);
      });

      it("follows exec mode turned on elsewhere (the desktop handle, a reload)", async () => {
        const { app } = stubRimExec();
        app.classList.add("exec-mode");
        await flush();
        expect(isOn("phone-exec-open")).toBe(true);
        expect(tab("phone-tab-exec").getAttribute("aria-expanded")).toBe("true");
      });

      it("from another page the exec tab brings the chat back with exec mode on, not off", async () => {
        const { app, pressed } = stubRimExec();
        app.classList.add("exec-mode");
        const chatNav = document.querySelector<HTMLElement>('.nav-btn[data-tab="chat"]')!;
        chatNav.addEventListener("click", () => chatNav.classList.add("nav-active"));
        chatNav.classList.remove("nav-active");
        await flush();
        // its panel is not on screen there, so its tab reads closed
        expect(tab("phone-tab-exec").getAttribute("aria-expanded")).toBe("false");
        expect(isOn("phone-exec-open")).toBe(false);
        tab("phone-tab-exec").click();
        expect(chatNav.classList.contains("nav-active")).toBe(true);
        expect(pressed).not.toHaveBeenCalled();
        expect(app.classList.contains("exec-mode")).toBe(true);
        expect(tab("phone-tab-exec").getAttribute("aria-expanded")).toBe("true");
      });

      it("hide while the keyboard is up; the composer focused at load does not hide them", async () => {
        document.querySelector(".chat-area")!.innerHTML = "<textarea></textarea>";
        const ta = document.querySelector("textarea")!;
        const tall = window.innerHeight;
        const setHeight = (h: number) => {
          Object.defineProperty(window, "innerHeight", { value: h, configurable: true });
          window.dispatchEvent(new Event("resize"));
        };
        try {
          ta.focus();
          await flush();
          expect(isOn("phone-keyboard")).toBe(false);
          setHeight(tall - 300);
          expect(isOn("phone-keyboard")).toBe(true);
          ta.blur();
          await flush();
          expect(isOn("phone-keyboard")).toBe(false);
        } finally {
          setHeight(tall);
        }
      });
    });

    describe("tickets drawer", () => {
      const tab = (id: string) => document.getElementById(id) as HTMLButtonElement;
      const isOn = (cls: string) => document.body.classList.contains(cls);
      const flush = () => new Promise((r) => setTimeout(r, 0));
      const RAIL =
        `<aside id="tickets-rail" class="tk-rail"><div class="tk-head-slot">` +
        `<button type="button" class="tk-add" data-tk-new="area-1">+</button></div><div class="tk-list">` +
        `<div class="tk-w" role="button" tabindex="0" data-tk-tab="tab-b"><span class="tk-title">Bravo</span>` +
        `<button type="button" class="tk-c" data-tk-rename="tab-b">Rename</button>` +
        `<button type="button" class="tk-c tk-sw" role="switch" aria-checked="false" data-tk-slave="tab-b">Slave</button>` +
        `<button type="button" class="tk-c tk-sleep" data-tk-sleep="tab-b">Close</button></div>` +
        `<div class="tk-w" role="button" tabindex="0" data-tk-job="job-1"><span class="tk-title">Job</span>` +
        `<button type="button" class="tk-rm" data-tk-rm="job-1">×</button></div>` +
        `<button type="button" class="tk-nap" data-tk-wake="k9">Nap</button>` +
        `<button type="button" class="tk-nap tk-nap--more" data-tk-more="area-1">+3</button>` +
        `</div></aside>`;
      /** What app.ts does with the area switch on: the rail in #app, and #app.tk-on. */
      const areasOn = async () => {
        const app = document.getElementById("app")!;
        app.insertAdjacentHTML("beforeend", RAIL);
        app.classList.add("tk-on");
        await flush();
      };
      const swipe = (x0: number, x1: number, y: number) => {
        document.dispatchEvent(pointer("pointerdown", x0, y, 0));
        document.dispatchEvent(pointer("pointermove", x0 + (x1 > x0 ? 25 : -25), y + 2, 50));
        document.dispatchEvent(pointer("pointermove", x1, y + 4, 400));
        document.dispatchEvent(pointer("pointerup", x1, y + 4, 600));
      };
      const fromRight = (y: number) => swipe(window.innerWidth - 5, window.innerWidth - 250, y);
      const top = () => Math.round(window.innerHeight * 0.25);
      const bottom = () => Math.round(window.innerHeight * 0.75);
      const tapIn = async (sel: string) => {
        document.querySelector<HTMLElement>(`#tickets-rail ${sel}`)!.click();
        await flush();
      };

      it("has its tab only while the area switch is on, on the right rim above the panels tab", async () => {
        expect(tab("phone-tab-tickets").hidden).toBe(true);
        await areasOn();
        const el = tab("phone-tab-tickets");
        expect(el.hidden).toBe(false);
        expect(el.classList.contains("phone-rim-tab")).toBe(true);
        expect(el.classList.contains("rim-handle--left")).toBe(true);
        expect(el.getAttribute("aria-controls")).toBe("tickets-rail");
        expect(el.hasAttribute("data-hint")).toBe(false);
        el.click();
        expect(isOn("phone-tickets-open")).toBe(true);
        // the switch goes off with the drawer open: the drawer closes and the tab goes
        document.getElementById("app")!.classList.remove("tk-on");
        await flush();
        expect(isOn("phone-tickets-open")).toBe(false);
        expect(tab("phone-tab-tickets").hidden).toBe(true);
        el.click();
        expect(isOn("phone-tickets-open")).toBe(false);
        // phone mode off: hidden too
        document.getElementById("app")!.classList.add("tk-on");
        await flush();
        expect(tab("phone-tab-tickets").hidden).toBe(false);
        mq.matches = false;
        mq.listeners.forEach((fn) => fn());
        expect(tab("phone-tab-tickets").hidden).toBe(true);
      });

      it("its tab opens and closes the drawer, and one drawer is open at a time", async () => {
        await areasOn();
        tab("phone-tab-tickets").click();
        expect(isOn("phone-tickets-open")).toBe(true);
        expect(tab("phone-tab-tickets").getAttribute("aria-expanded")).toBe("true");
        tab("phone-tab-tickets").click();
        expect(isOn("phone-tickets-open")).toBe(false);
        tab("phone-tab-tickets").click();
        tab("phone-tab-panels").click();
        expect(isOn("phone-tickets-open")).toBe(false);
        expect(isOn("phone-right-open")).toBe(true);
        tab("phone-tab-tickets").click();
        expect(isOn("phone-right-open")).toBe(false);
        expect(isOn("phone-tickets-open")).toBe(true);
        tab("phone-tab-nav").click();
        expect(isOn("phone-tickets-open")).toBe(false);
        expect(isOn("phone-left-open")).toBe(true);
        tab("phone-tab-tickets").click();
        ctl.toggleSheet(true);
        expect(isOn("phone-tickets-open")).toBe(false);
        tab("phone-tab-tickets").click();
        expect(isOn("phone-tickets-open")).toBe(true);
        const back = (window as Window & { __jarvisBack?: () => boolean }).__jarvisBack!;
        expect(back()).toBe(true);
        expect(isOn("phone-tickets-open")).toBe(false);
        tab("phone-tab-tickets").click();
        expect(ctl.closeAll()).toBe(true);
        expect(ctl.closeAll()).toBe(false);
      });

      it("a right-edge drag opens tickets from the top half and the panels from the bottom half", async () => {
        await areasOn();
        document.dispatchEvent(pointer("pointerdown", window.innerWidth - 5, top(), 0));
        document.dispatchEvent(pointer("pointermove", window.innerWidth - 30, top(), 50));
        document.dispatchEvent(pointer("pointermove", window.innerWidth - 200, top(), 400));
        // the drawer and its own tab follow the finger
        expect(isOn("phone-tickets-drag")).toBe(true);
        expect(isOn("phone-right-drag")).toBe(false);
        expect(document.getElementById("tickets-rail")!.style.transform).toMatch(/^translateX\(/);
        expect(tab("phone-tab-tickets").style.transform).toMatch(/^translateX\(-/);
        document.dispatchEvent(pointer("pointerup", window.innerWidth - 200, top(), 600));
        expect(isOn("phone-tickets-open")).toBe(true);
        expect(isOn("phone-tickets-drag")).toBe(false);
        expect(document.getElementById("tickets-rail")!.style.transform).toBe("");
        expect(tab("phone-tab-tickets").style.transform).toBe("");
        // an open drawer closes with a drag from anywhere, the bottom half included
        swipe(150, 380, bottom());
        expect(isOn("phone-tickets-open")).toBe(false);
        fromRight(bottom());
        expect(isOn("phone-right-open")).toBe(true);
        expect(isOn("phone-tickets-open")).toBe(false);
      });

      it("without tickets the whole right edge opens the panels", () => {
        fromRight(top());
        expect(isOn("phone-right-open")).toBe(true);
        expect(isOn("phone-tickets-open")).toBe(false);
      });

      it("a left-edge drag opens the nav drawer from the top half and turns exec mode on from the bottom half", () => {
        const app = document.getElementById("app")!;
        const handle = document.createElement("button");
        handle.id = "rim-exec";
        const pressed = vi.fn(() => app.classList.toggle("exec-mode"));
        handle.addEventListener("click", pressed);
        app.appendChild(handle);
        swipe(5, 250, top());
        expect(isOn("phone-left-open")).toBe(true);
        ctl.closeAll();
        const exec = tab("phone-tab-exec");
        document.dispatchEvent(pointer("pointerdown", 5, bottom(), 0));
        document.dispatchEvent(pointer("pointermove", 30, bottom(), 50));
        document.dispatchEvent(pointer("pointermove", 200, bottom(), 400));
        // no drawer follows: the exec tab does, with its slide off
        expect(isOn("phone-left-drag")).toBe(false);
        expect(document.querySelector<HTMLElement>("nav.sidebar")!.style.transform).toBe("");
        const m = /^translateX\(([\d.]+)px\)$/.exec(exec.style.transform);
        expect(m).not.toBeNull();
        expect(Number(m![1])).toBeGreaterThan(0);
        expect(exec.style.transition).toBe("none");
        document.dispatchEvent(pointer("pointerup", 200, bottom(), 600));
        expect(pressed).toHaveBeenCalledTimes(1);
        expect(app.classList.contains("exec-mode")).toBe(true);
        expect(isOn("phone-exec-open")).toBe(true);
        expect(isOn("phone-left-open")).toBe(false);
        expect(exec.style.transform).toBe("");
        expect(exec.style.transition).toBe("");
        // its release is not a second press of the tab
        exec.click();
        expect(app.classList.contains("exec-mode")).toBe(true);
        // exec mode on screen: the bottom-left drag is not ours, and it does not open the nav drawer either
        swipe(5, 250, bottom());
        expect(pressed).toHaveBeenCalledTimes(1);
        expect(isOn("phone-left-open")).toBe(false);
        expect(app.classList.contains("exec-mode")).toBe(true);
      });

      it("a short bottom-left pull snaps back and leaves exec mode off", () => {
        const app = document.getElementById("app")!;
        document.dispatchEvent(pointer("pointerdown", 5, bottom(), 0));
        document.dispatchEvent(pointer("pointermove", 30, bottom(), 200));
        document.dispatchEvent(pointer("pointermove", 50, bottom(), 400));
        document.dispatchEvent(pointer("pointerup", 50, bottom(), 600));
        expect(app.classList.contains("exec-mode")).toBe(false);
        expect(tab("phone-tab-exec").style.transform).toBe("");
      });

      it("a card, a job card, the + and a wake chip close the drawer and show the chat", async () => {
        await areasOn();
        const chatNav = document.querySelector<HTMLElement>('.nav-btn[data-tab="chat"]')!;
        chatNav.addEventListener("click", () => chatNav.classList.add("nav-active"));
        for (const sel of [
          ".tk-title",
          '[data-tk-job="job-1"] .tk-title',
          "[data-tk-new]",
          "[data-tk-wake]",
        ]) {
          chatNav.classList.remove("nav-active");
          ctl.closeAll();
          tab("phone-tab-tickets").click();
          await tapIn(sel);
          expect(isOn("phone-tickets-open"), sel).toBe(false);
          expect(chatNav.classList.contains("nav-active"), sel).toBe(true);
        }
      });

      it("a card's controls leave the drawer open; +n opens Projects in the panels drawer", async () => {
        await areasOn();
        tab("phone-tab-tickets").click();
        for (const sel of [
          "[data-tk-rename]",
          "[data-tk-slave]",
          "[data-tk-sleep]",
          "[data-tk-rm]",
        ]) {
          await tapIn(sel);
          expect(isOn("phone-tickets-open"), sel).toBe(true);
        }
        // the field a Rename puts on the card takes its own taps
        document
          .querySelector(".tk-title")!
          .insertAdjacentHTML("beforeend", '<input type="text" class="tk-rename">');
        await tapIn(".tk-rename");
        expect(isOn("phone-tickets-open")).toBe(true);
        await tapIn("[data-tk-more]");
        expect(isOn("phone-tickets-open")).toBe(false);
        expect(isOn("phone-right-open")).toBe(true);
      });
    });

    it("a view picked in the left drawer closes it", () => {
      ctl.openDrawer("left");
      document.querySelector<HTMLElement>('.nav-btn[data-tab="overview"]')!.click();
      expect(document.body.classList.contains("phone-left-open")).toBe(false);
    });

    it("the ⚙ at the drawer's foot opens its card and leaves the drawer open", () => {
      // What settings-button.ts puts in the column's foot.
      document
        .querySelector("nav.sidebar")!
        .insertAdjacentHTML(
          "beforeend",
          '<div class="nav-foot"><button class="nav-btn nav-card-btn" id="nav-settings"></button></div>',
        );
      ctl.openDrawer("left");
      document.querySelector<HTMLElement>("#nav-settings")!.click();
      expect(document.body.classList.contains("phone-left-open")).toBe(true);
    });

    it("the projects' list opens inside the left drawer; a project picked in it closes it", () => {
      // What projects.ts puts after the Chat button.
      document
        .querySelector('.nav-btn[data-tab="chat"]')!
        .insertAdjacentHTML(
          "afterend",
          '<button class="nav-btn" id="projects-btn"></button><div id="projects-list">' +
            '<button class="project-open"></button><button class="project-edit"></button></div>',
        );
      ctl.openDrawer("left");
      for (const [pressed, open] of [
        ["#projects-btn", true],
        [".project-edit", true],
        [".project-open", false],
      ] as const) {
        document.querySelector<HTMLElement>(pressed)!.click();
        expect(document.body.classList.contains("phone-left-open"), pressed).toBe(open);
      }
    });

    it("a chat picked in the sessions panel closes the right drawer; its buttons do not", async () => {
      ctl.openDrawer("right");
      document.querySelector<HTMLElement>(".session-delete-btn")!.click();
      await new Promise((r) => setTimeout(r, 0));
      expect(document.body.classList.contains("phone-right-open")).toBe(true);
      document.querySelector<HTMLElement>(".session-label")!.click();
      await new Promise((r) => setTimeout(r, 0));
      expect(document.body.classList.contains("phone-right-open")).toBe(false);
    });

    // 2026-12-06: three empty "New chat" tabs in ten seconds on the phone. The drawer covers the screen,
    // so a new chat made from it opened unseen and the tap was repeated.
    it("a new chat made in the right drawer closes it: the tickets' + and the Projects' + New chat", async () => {
      for (const sel of [".tk-add", ".proj-add"]) {
        ctl.openDrawer("right");
        expect(document.body.classList.contains("phone-right-open")).toBe(true);
        document.querySelector<HTMLElement>(sel)!.click();
        await new Promise((r) => setTimeout(r, 0));
        expect(document.body.classList.contains("phone-right-open"), sel).toBe(false);
      }
    });

    it("__jarvisBack closes the top layer and says whether it did", () => {
      const back = (window as Window & { __jarvisBack?: () => boolean }).__jarvisBack!;
      expect(back()).toBe(false);
      ctl.toggleSheet(true);
      expect(back()).toBe(true);
      expect(document.body.classList.contains("phone-sheet-open")).toBe(false);
      ctl.openDrawer("right");
      expect(back()).toBe(true);
      expect(back()).toBe(false);
    });

    it("a swipe in from the left edge opens the left drawer", () => {
      document.dispatchEvent(pointer("pointerdown", 5, 300, 0));
      document.dispatchEvent(pointer("pointermove", 30, 302, 50));
      expect(document.body.classList.contains("phone-dragging")).toBe(true);
      document.dispatchEvent(pointer("pointermove", 200, 304, 400));
      document.dispatchEvent(pointer("pointerup", 200, 304, 600));
      expect(document.body.classList.contains("phone-left-open")).toBe(true);
      expect(document.body.classList.contains("phone-dragging")).toBe(false);
      expect(document.querySelector<HTMLElement>("nav.sidebar")!.style.transform).toBe("");
    });

    it("a short slow pull from the right edge snaps back closed", () => {
      const w = window.innerWidth;
      document.dispatchEvent(pointer("pointerdown", w - 5, 300, 0));
      document.dispatchEvent(pointer("pointermove", w - 40, 300, 200));
      document.dispatchEvent(pointer("pointermove", w - 60, 300, 400));
      document.dispatchEvent(pointer("pointerup", w - 60, 300, 600));
      expect(document.body.classList.contains("phone-right-open")).toBe(false);
    });

    it("a fast flick from the right edge opens the right drawer", () => {
      const w = window.innerWidth;
      document.dispatchEvent(pointer("pointerdown", w - 5, 300, 0));
      document.dispatchEvent(pointer("pointermove", w - 20, 300, 10));
      document.dispatchEvent(pointer("pointermove", w - 60, 300, 60));
      document.dispatchEvent(pointer("pointerup", w - 60, 300, 70));
      expect(document.body.classList.contains("phone-right-open")).toBe(true);
    });

    it("never hijacks a vertical scroll, a mid-screen drag or a mouse", () => {
      document.dispatchEvent(pointer("pointerdown", 5, 300, 0));
      document.dispatchEvent(pointer("pointermove", 9, 340, 50));
      document.dispatchEvent(pointer("pointermove", 200, 400, 100));
      document.dispatchEvent(pointer("pointerup", 200, 400, 150));
      expect(document.body.classList.contains("phone-left-open")).toBe(false);

      document.dispatchEvent(pointer("pointerdown", 300, 300, 0));
      document.dispatchEvent(pointer("pointermove", 500, 300, 50));
      document.dispatchEvent(pointer("pointerup", 500, 300, 100));
      expect(document.body.classList.contains("phone-left-open")).toBe(false);

      document.dispatchEvent(pointer("pointerdown", 5, 300, 0, "mouse"));
      document.dispatchEvent(pointer("pointermove", 200, 300, 50, "mouse"));
      document.dispatchEvent(pointer("pointerup", 200, 300, 100, "mouse"));
      expect(document.body.classList.contains("phone-left-open")).toBe(false);
    });

    it("swiping an open drawer back toward its edge closes it", () => {
      ctl.openDrawer("left");
      document.dispatchEvent(pointer("pointerdown", 250, 300, 0));
      document.dispatchEvent(pointer("pointermove", 230, 300, 50));
      document.dispatchEvent(pointer("pointermove", 100, 300, 400));
      document.dispatchEvent(pointer("pointerup", 100, 300, 600));
      expect(document.body.classList.contains("phone-left-open")).toBe(false);
    });
  });
});
