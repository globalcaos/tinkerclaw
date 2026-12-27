import { afterEach, describe, expect, it, vi } from "vitest";
import { closeTopbarCard, refillTopbarCard, toggleTopbarCard } from "./topbar-card.js";

// The card beside a button at the foot of the left column (the ⚙). jsdom lays nothing out: the button's box and the
// card's height are stand-ins, and the window is jsdom's 768 px tall.

describe("the card beside a button of the left column", () => {
  afterEach(() => {
    closeTopbarCard();
    vi.restoreAllMocks();
  });

  it("grows upward when a fold in it opens, bottom level with the button, and stops 8 px under the top", () => {
    document.body.innerHTML = `<nav><button id="b"></button></nav>`;
    const button = document.getElementById("b")!;
    button.getBoundingClientRect = () =>
      ({ top: 680, bottom: 700, left: 0, right: 40, width: 40, height: 20 }) as DOMRect;
    let height = 200;
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(() => height);
    let fold!: HTMLDetailsElement;
    toggleTopbarCard(button, "settings-menu", (card) => {
      fold = document.createElement("details");
      card.append(fold);
    });
    const card = document.getElementById("settings-menu")!;
    expect(card.style.top).toBe("500px");

    // A group opens: the card is 600 px tall now, its bottom still at the button's (700).
    height = 600;
    fold.dispatchEvent(new Event("toggle"));
    expect(card.style.top).toBe("100px");

    // Taller than the room above the button: it stops 8 px under the window's top.
    height = 900;
    fold.dispatchEvent(new Event("toggle"));
    expect(card.style.top).toBe("8px");
  });

  it("drawn anew, keeps its open folds, the focus and its scroll, and stands where its new height puts it", () => {
    document.body.innerHTML = `<nav><button id="b"></button></nav>`;
    const button = document.getElementById("b")!;
    button.getBoundingClientRect = () =>
      ({ top: 680, bottom: 700, left: 0, right: 40, width: 40, height: 20 }) as DOMRect;
    let height = 200;
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(() => height);
    let pass = 0;
    toggleTopbarCard(button, "settings-menu", (card) => {
      pass += 1;
      // A browser puts an emptied card back at its top; jsdom keeps the number, so the fill does it here.
      card.scrollTop = 0;
      for (const group of ["a", "b"]) {
        const fold = document.createElement("details");
        fold.dataset.group = group;
        const row = document.createElement("button");
        row.textContent = `${group}-${pass}`;
        fold.append(document.createElement("summary"), row);
        card.append(fold);
      }
    });
    const card = document.getElementById("settings-menu")!;
    card.querySelector<HTMLDetailsElement>('details[data-group="b"]')!.open = true;
    card.querySelector<HTMLElement>('details[data-group="b"] button')!.focus();
    card.scrollTop = 40;
    height = 500;

    refillTopbarCard("settings-menu");
    expect(pass).toBe(2);
    expect(card.querySelector<HTMLDetailsElement>('details[data-group="a"]')!.open).toBe(false);
    expect(card.querySelector<HTMLDetailsElement>('details[data-group="b"]')!.open).toBe(true);
    // The row without an id is found again by its place: the new one, in the new card.
    expect(document.activeElement?.textContent).toBe("b-2");
    expect(card.scrollTop).toBe(40);
    // Placed again for its new height, bottom level with the button (700).
    expect(card.style.top).toBe("200px");
  });

  it("a card under a top-bar button can be drawn anew too", () => {
    document.body.innerHTML = `<div class="topbar"><button id="b"></button></div>`;
    const button = document.getElementById("b")!;
    let pass = 0;
    toggleTopbarCard(button, "settings-menu", (card) => {
      pass += 1;
      card.textContent = `pass ${pass}`;
    });
    refillTopbarCard("settings-menu");
    expect(document.getElementById("settings-menu")!.textContent).toBe("pass 2");
  });
});
