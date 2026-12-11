import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mountPanelHandle, type RimEdge } from "./panel-handle.js";

let host: HTMLElement;
let open: boolean;
let asked: boolean[];

function mount(edge: RimEdge = "left", startOpen = true, controls?: string) {
  open = startOpen;
  return mountPanelHandle(host, {
    id: "rim-side",
    name: "Side panel",
    edge,
    controls,
    isOpen: () => open,
    setOpen: (next) => {
      asked.push(next);
      open = next;
    },
  });
}

beforeEach(() => {
  asked = [];
  document.body.innerHTML = '<div id="app"></div>';
  host = document.getElementById("app")!;
});
afterEach(() => {
  document.body.innerHTML = "";
});

describe("a panel handle", () => {
  it("is a native button in the host, named for its panel, on the rim it was given", () => {
    const { el } = mount("top", true, "right-panels");
    expect(el.parentElement).toBe(host);
    // A <button type=button> is what makes Tab reach it and Enter or Space press it, with no key code here.
    expect(el.tagName).toBe("BUTTON");
    expect(el.type).toBe("button");
    expect(el.tabIndex).toBe(0);
    expect(el.id).toBe("rim-side");
    expect(el.dataset.hint).toBe("Side panel");
    expect(el.getAttribute("aria-label")).toBe("Side panel");
    expect(el.getAttribute("aria-controls")).toBe("right-panels");
    expect(el.classList.contains("rim-handle--top")).toBe(true);
    expect(el.querySelector("svg.rim-chevron")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("shows the state it starts in", () => {
    const shut = mount("left", false).el;
    expect(shut.getAttribute("aria-expanded")).toBe("false");
    expect(shut.classList.contains("rim-handle--closed")).toBe(true);
    expect(asked).toEqual([]);
  });

  it("closes an open panel on a press, opens it on the next, and shows each state", () => {
    const { el } = mount();
    expect(el.getAttribute("aria-expanded")).toBe("true");
    expect(el.classList.contains("rim-handle--closed")).toBe(false);

    el.click();
    expect(asked).toEqual([false]);
    expect(el.getAttribute("aria-expanded")).toBe("false");
    expect(el.classList.contains("rim-handle--closed")).toBe(true);

    el.click();
    expect(asked).toEqual([false, true]);
    expect(el.getAttribute("aria-expanded")).toBe("true");
    expect(el.classList.contains("rim-handle--closed")).toBe(false);
  });

  it("follows a change made elsewhere once told to", () => {
    const handle = mount();
    open = false;
    handle.sync();
    expect(handle.el.getAttribute("aria-expanded")).toBe("false");
    handle.el.click();
    expect(asked).toEqual([true]);
  });

  it("leaves aria-controls off when no panel id is given", () => {
    expect(mount().el.hasAttribute("aria-controls")).toBe(false);
  });
});
